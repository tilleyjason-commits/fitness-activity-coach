import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { format, subDays } from 'date-fns';
import { Loader2 } from 'lucide-react';
import { ConfirmInline, useInlineConfirm } from '~/components/ConfirmInline';
import { PageHeader } from '~/components/PageHeader';
import { ReplaceWorkoutConfirm } from '~/components/ReplaceWorkoutConfirm';
import { TrainingTabs } from '~/components/TrainingTabs';
import { useAuth } from '~/context/AuthContext';
import { EXERCISES } from '~/lib/fittrack-exercises';
import {
  getPlan,
  listCustomExercises,
  listPlans,
  PlanChangedError,
  saveCustomExercise,
  savePlan,
  setActivePlan,
  type CustomExercise,
  type PlanSummary,
  type TrainingPlan,
} from '~/lib/plan-repo';
import {
  applyWeekPreview,
  copyDay,
  estimateSessionMinutes,
  previewNextWeek,
  type PlanDayDraft,
  type PlanExerciseDraft,
  type PlanFocus,
  type PlanLevel,
  type WeekPreview,
} from '~/lib/training-surface';
import type { WorkoutState } from '~/lib/types';
import { friendlyErrorMessage, logTechnicalError, type UserErrorContext } from '~/lib/user-errors';
import {
  WEEKDAYS,
  createWorkoutExercise,
  fillWeightsFromHistory,
  getTodayWeekday,
  needsWeight,
} from '~/lib/workout-mappers';
import { getWorkoutHistory } from '~/lib/workout-repo';
import { assertNoLoggedWork, startWorkoutSession, WorkoutInProgressError } from '~/lib/workout-start';
import type { CloudWorkout } from '~/lib/workout-sync';

const FOCI: PlanFocus[] = ['bulking', 'maintaining', 'cutting', 'sport'];
const LEVELS: PlanLevel[] = ['beginner', 'intermediate', 'advanced'];
const MAX_WEEKS = 12;
/** Starting a workout matters more than its suggested weights. */
const HISTORY_WAIT_MS = 4000;
const SECONDARY =
  'min-h-11 rounded-xl border border-slate-300 px-3 text-sm font-semibold disabled:opacity-50 dark:border-slate-600';

function blankDay(weekIndex: number, dayIndex: number): PlanDayDraft {
  const weekday = WEEKDAYS[dayIndex];
  return { weekIndex, dayIndex, weekday, name: weekday, restDay: false, exercises: [] };
}

function blankPlan(): TrainingPlan {
  return {
    id: '',
    name: 'My plan',
    focus: 'maintaining',
    level: 'intermediate',
    description: '',
    weekCount: 4,
    currentWeek: 1,
    active: false,
    updatedAt: null,
    days: WEEKDAYS.map((_, dayIndex) => ({ ...blankDay(1, dayIndex), restDay: dayIndex > 4 })),
  };
}

function countExercises(day: PlanDayDraft): string {
  return `${day.exercises.length} ${day.exercises.length === 1 ? 'exercise' : 'exercises'}`;
}

function workingSet(index: number): PlanExerciseDraft['sets'][number] {
  return {
    setIndex: index,
    setType: 'working',
    reps: 8,
    weight: 0,
    durationSeconds: null,
    restSeconds: 90,
  };
}

/** Last time's weights where the plan has none, or the workout as planned when history is unavailable. */
async function withLastWeights(userId: string, workout: WorkoutState): Promise<WorkoutState> {
  if (!workout.exercises.some((item) => item.sets.some((set) => needsWeight(item, set)))) return workout;
  let timer: number | undefined;
  try {
    const history = await Promise.race([
      getWorkoutHistory(userId),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error('Workout history took too long')), HISTORY_WAIT_MS);
      }),
    ]);
    return fillWeightsFromHistory(workout, history);
  } catch (e) {
    logTechnicalError('plans', e);
    return workout;
  } finally {
    window.clearTimeout(timer);
  }
}

/** A question asked before something is discarded, shown next to its trigger. */
interface Question {
  place: 'plans' | 'day' | 'actions';
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
  run: () => void;
}

type Busy = 'opening' | 'saving' | 'activating' | 'previewing' | 'starting';

/** A fresh editor per account, so nothing open or in flight carries over. */
export default function PlansPage() {
  const { user } = useAuth();
  return <PlansEditor key={user?.id} />;
}

function PlansEditor() {
  const { user } = useAuth();
  const userId = user?.id;
  const navigate = useNavigate();
  const [plans, setPlans] = useState<PlanSummary[]>([]);
  const [plan, setPlan] = useState<TrainingPlan>(blankPlan);
  // The copy last loaded or saved. Every edit makes a new object.
  const [savedPlan, setSavedPlan] = useState<TrainingPlan>(plan);
  // For a save that is confirmed later: it must include the newest edits.
  const planRef = useRef(plan);
  useLayoutEffect(() => {
    planRef.current = plan;
  }, [plan]);
  const [week, setWeek] = useState(1);
  const [dayIndex, setDayIndex] = useState(0);
  const [custom, setCustom] = useState<CustomExercise[]>([]);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [question, setQuestion] = useState<Question | null>(null);
  const confirm = useInlineConfirm();
  const [startError, setStartError] = useState<string | null>(null);
  /** The workout a start would replace, and the new one if it was already filled in. */
  const [inProgress, setInProgress] = useState<{ current: CloudWorkout; filled: WorkoutState | null } | null>(null);
  // A start that is still waiting must not go through after the user has left.
  const openRef = useRef(true);
  useEffect(() => {
    openRef.current = true;
    return () => {
      openRef.current = false;
    };
  }, []);
  const startButtonRef = useRef<HTMLButtonElement>(null);
  /** Only shown while the days and week it was made from are on screen. */
  const [preview, setPreview] = useState<(WeekPreview & { days: PlanDayDraft[]; week: number }) | null>(null);
  const [customName, setCustomName] = useState('');

  const dirty = plan !== savedPlan;
  const locked = busy !== null || confirm.open || inProgress !== null;
  // The answer must apply to the plan and day the question was about, and
  // edits made while another plan opens would be replaced by it.
  const frozen = confirm.open || inProgress !== null || busy === 'opening' || busy === 'starting';
  const shownPreview = preview && preview.days === plan.days && preview.week === week ? preview : null;

  const showPlan = useCallback((next: TrainingPlan) => {
    setPlan(next);
    setSavedPlan(next);
    setWeek(Math.min(next.currentWeek, next.weekCount));
    setDayIndex(0);
    setError(null);
    setJustSaved(false);
    setInProgress(null);
    setStartError(null);
  }, []);

  function fail(e: unknown, context: UserErrorContext) {
    logTechnicalError('plans', e);
    setError(friendlyErrorMessage(e, context));
  }

  const load = useCallback(async () => {
    if (!userId) return;
    setLoading(true);
    setLoadError(null);
    try {
      const [summaries, customRows] = await Promise.all([listPlans(userId), listCustomExercises(userId)]);
      const first = summaries.find((item) => item.active) ?? summaries[0];
      const next = first ? await getPlan(first.id) : blankPlan();
      setPlans(summaries);
      setCustom(customRows);
      showPlan(next);
    } catch (e) {
      logTechnicalError('plans', e);
      setLoadError(friendlyErrorMessage(e, 'load'));
    } finally {
      setLoading(false);
    }
  }, [showPlan, userId]);

  // By id: a refreshed session is a new user object and must not reload over edits.
  useEffect(() => {
    void load();
  }, [load]);

  function ask(trigger: HTMLButtonElement, next: Question) {
    confirm.triggerRef.current = trigger;
    setQuestion(next);
    confirm.show();
  }

  /** Run now, or after the user agrees to drop unsaved changes. */
  function leavePlan(
    trigger: HTMLButtonElement,
    place: Question['place'],
    confirmLabel: string,
    run: () => void,
  ) {
    if (!dirty) {
      run();
      return;
    }
    ask(trigger, {
      place,
      title: `Leave “${plan.name}” with unsaved changes?`,
      description: 'Your changes since the last save will be lost.',
      confirmLabel,
      cancelLabel: 'Keep editing',
      run,
    });
  }

  function questionAt(place: Question['place']): ReactNode {
    if (!confirm.open || question?.place !== place) return null;
    return (
      <ConfirmInline
        title={question.title}
        description={question.description}
        confirmLabel={question.confirmLabel}
        cancelLabel={question.cancelLabel}
        onConfirm={() => {
          confirm.dismiss();
          question.run();
        }}
        onCancel={confirm.cancel}
      />
    );
  }

  async function openPlan(id: string) {
    setBusy('opening');
    setError(null);
    try {
      showPlan(await getPlan(id));
    } catch (e) {
      fail(e, 'load');
    } finally {
      setBusy(null);
    }
  }

  /** Current plan list, or null when only the refresh failed. */
  async function refreshPlans(): Promise<PlanSummary[] | null> {
    if (!userId) return null;
    try {
      const summaries = await listPlans(userId);
      setPlans(summaries);
      return summaries;
    } catch (e) {
      logTechnicalError('plans', e);
      return null;
    }
  }

  const dayAt = (weekIndex: number, index: number) =>
    plan.days.find((item) => item.weekIndex === weekIndex && item.dayIndex === index) ?? blankDay(weekIndex, index);
  const day = dayAt(week, dayIndex);
  const library = useMemo(() => {
    const catalog = [
      ...EXERCISES.map((exercise) => ({
        id: exercise.id,
        name: exercise.name,
        muscleGroup: exercise.muscleGroup,
        equipment: exercise.equipment ?? 'Other',
      })),
      ...custom.map((exercise) => ({
        id: exercise.id,
        name: exercise.name,
        muscleGroup: exercise.muscleGroup,
        equipment: exercise.equipment,
      })),
    ];
    const needle = query.trim().toLowerCase();
    return needle ? catalog.filter((item) => item.name.toLowerCase().includes(needle)) : catalog.slice(0, 12);
  }, [custom, query]);

  function updateDay(next: PlanDayDraft) {
    setPlan((current) => ({
      ...current,
      days: current.days.some((item) => item.weekIndex === next.weekIndex && item.dayIndex === next.dayIndex)
        ? current.days.map((item) =>
            item.weekIndex === next.weekIndex && item.dayIndex === next.dayIndex ? next : item,
          )
        : [...current.days, next],
    }));
  }

  // Sunday continues on the next week's Monday, when the plan has one.
  const copyTarget = dayIndex < 6
    ? { week, dayIndex: dayIndex + 1 }
    : week < plan.weekCount ? { week: week + 1, dayIndex: 0 } : null;

  function copyToNextDay(trigger: HTMLButtonElement) {
    if (!copyTarget) return;
    const run = () =>
      setPlan((current) => ({ ...current, days: copyDay(current.days, day, copyTarget.week, copyTarget.dayIndex) }));
    const target = dayAt(copyTarget.week, copyTarget.dayIndex);
    if (target.restDay || target.exercises.length === 0) {
      run();
      return;
    }
    ask(trigger, {
      place: 'day',
      title: `Replace ${WEEKDAYS[copyTarget.dayIndex]}?`,
      description: `Its ${countExercises(target)} will be replaced by this day.`,
      confirmLabel: 'Replace',
      run,
    });
  }

  async function handleSave(trigger: HTMLButtonElement, overwrite = false) {
    if (!user) return;
    setError(null);
    setJustSaved(false);
    const submitted = planRef.current;
    if (!submitted.name.trim()) {
      setError('Give the plan a name first.');
      return;
    }
    setBusy('saving');
    try {
      const id = overwrite ? await savePlan(submitted, { overwrite }) : await savePlan(submitted);
      const summary = (await refreshPlans())?.find((item) => item.id === id);
      const stored = {
        id,
        active: summary?.active ?? submitted.active,
        updatedAt: summary?.updatedAt ?? null,
      };
      const saved: TrainingPlan = {
        ...submitted,
        ...stored,
        // The server keeps no exercises on a rest day.
        days: submitted.days.some((item) => item.restDay && item.exercises.length > 0)
          ? submitted.days.map((item) => (item.restDay ? { ...item, exercises: [] } : item))
          : submitted.days,
      };
      if (!summary) setPlans((current) => [saved, ...current.filter((item) => item.id !== id)]);
      setSavedPlan(saved);
      setPlan((current) => (current === submitted ? saved : { ...current, ...stored }));
      setJustSaved(true);
    } catch (e) {
      if (e instanceof PlanChangedError) {
        ask(trigger, {
          place: 'actions',
          title: 'This plan changed since you opened it. Replace it?',
          description: 'It was saved or made active somewhere else. Saving yours replaces that version.',
          confirmLabel: 'Replace it with mine',
          run: () => void handleSave(trigger, true),
        });
      } else fail(e, 'save');
    } finally {
      setBusy(null);
    }
  }

  async function handleActivate() {
    setBusy('activating');
    setError(null);
    try {
      const stored = async () => (await refreshPlans())?.find((item) => item.id === plan.id);
      const before = await stored();
      await setActivePlan(plan.id);
      const summary = await stored();
      // Activating changes the version too. If this copy was already outdated,
      // keep its old version so the next save still asks.
      const updatedAt = summary && before?.updatedAt === plan.updatedAt ? summary.updatedAt : plan.updatedAt;
      const activate = (current: TrainingPlan): TrainingPlan => ({ ...current, active: true, updatedAt });
      if (!summary) setPlans((current) => current.map((item) => ({ ...item, active: item.id === plan.id })));
      const activated = activate(savedPlan);
      setSavedPlan(activated);
      setPlan((current) => (current === savedPlan ? activated : activate(current)));
    } catch (e) {
      fail(e, 'save');
    } finally {
      setBusy(null);
    }
  }

  async function handlePreview() {
    if (!user) return;
    const { days } = plan;
    setBusy('previewing');
    setError(null);
    try {
      const since = format(subDays(new Date(), 6), 'yyyy-MM-dd');
      const history = (await getWorkoutHistory(user.id)).filter((entry) => entry.date >= since);
      setPreview({ ...previewNextWeek(days, week, history), days, week });
    } catch (e) {
      fail(e, 'load');
    } finally {
      setBusy(null);
    }
  }

  function applyPreview(shown: WeekPreview) {
    setPlan((current) => ({
      ...current,
      weekCount: Math.max(current.weekCount, week + 1),
      days: applyWeekPreview(current.days, week, shown),
    }));
    setPreview(null);
    setWeek(week + 1);
  }

  function closeInProgress() {
    setInProgress(null);
    // Focus returns once the button is enabled again.
    confirm.triggerRef.current = startButtonRef.current;
    confirm.cancel();
  }

  const canStart = !day.restDay && day.exercises.length > 0;

  async function handleStart(replacing?: { current: CloudWorkout; filled: WorkoutState | null }) {
    if (!user || !canStart) return;
    const today = format(new Date(), 'yyyy-MM-dd');
    const workout: WorkoutState = {
      date: today,
      cardioExercises: [],
      exercises: day.exercises.map((exercise) => {
        const target = exercise.sets.find((set) => set.setType !== 'warmup') ?? exercise.sets[0];
        const created = createWorkoutExercise(
          { id: exercise.exerciseId, name: exercise.name, muscleGroup: exercise.muscleGroup },
          exercise.sets.length || 1,
          target?.reps || 8,
          target?.weight ?? 0,
        );
        created.logType = exercise.logType;
        created.notes = exercise.notes;
        created.restSeconds = exercise.restSeconds;
        created.supersetGroup = exercise.supersetGroup;
        created.sets = exercise.sets.map((set) => ({
          reps: set.reps ?? 0,
          weight: set.weight ?? 0,
          rir: null,
          completed: false,
          setType: set.setType,
          durationSeconds: set.durationSeconds,
        }));
        return created;
      }),
    };
    setBusy('starting');
    setStartError(null);
    // Unless midnight passed while the question was open.
    let filled = replacing?.filled?.date === today ? replacing.filled : null;
    try {
      // First what this device already knows, so the question needs no wait.
      if (!replacing) assertNoLoggedWork(user.id, today);
      filled ??= await withLastWeights(user.id, workout);
      if (!openRef.current) return;
      await startWorkoutSession(user.id, filled, null, replacing?.current);
      if (openRef.current) navigate('/training');
    } catch (e) {
      if (e instanceof WorkoutInProgressError) setInProgress({ current: e.current, filled });
      else {
        if (replacing) closeInProgress();
        logTechnicalError('plans', e);
        setStartError(friendlyErrorMessage(e, 'save'));
      }
      setBusy(null);
    }
  }

  return (
    <div>
      <PageHeader title="Plans" subtitle="Named plans, weeks, and the day you will actually lift" />
      <TrainingTabs />
      {loading ? (
        <div className="flex justify-center py-10">
          <Loader2 className="h-6 w-6 animate-spin text-emerald-500" aria-label="Loading plans" />
        </div>
      ) : loadError ? (
        <div className="card space-y-3">
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">{loadError}</p>
          <button type="button" className="btn-primary" onClick={() => void load()}>Retry</button>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap gap-2">
            {plans.map((item) => (
              <button
                key={item.id}
                type="button"
                className={SECONDARY}
                disabled={locked}
                onClick={(e) => leavePlan(e.currentTarget, 'plans', 'Discard changes', () => void openPlan(item.id))}
              >
                {item.name}
                {item.active ? ' · active' : ''}
              </button>
            ))}
            <button
              type="button"
              className="btn-primary"
              disabled={locked}
              onClick={(e) => leavePlan(e.currentTarget, 'plans', 'Discard changes', () => showPlan(blankPlan()))}
            >
              New plan
            </button>
          </div>
          {questionAt('plans')}

          <fieldset className="min-w-0 space-y-4" disabled={frozen}>

          <section className="card space-y-3" aria-label="Plan identity">
            <label className="label" htmlFor="plan-name">Name</label>
            <input id="plan-name" className="field" value={plan.name} onChange={(e) => setPlan({ ...plan, name: e.target.value })} />
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-sm font-semibold">
                Focus
                <select className="field mt-1" value={plan.focus} onChange={(e) => setPlan({ ...plan, focus: e.target.value as PlanFocus })}>
                  {FOCI.map((focus) => <option key={focus} value={focus}>{focus}</option>)}
                </select>
              </label>
              <label className="text-sm font-semibold">
                Level
                <select className="field mt-1" value={plan.level} onChange={(e) => setPlan({ ...plan, level: e.target.value as PlanLevel })}>
                  {LEVELS.map((level) => <option key={level} value={level}>{level}</option>)}
                </select>
              </label>
            </div>
            <label className="label" htmlFor="plan-description">Description</label>
            <textarea id="plan-description" className="field min-h-[5rem]" maxLength={500} value={plan.description} onChange={(e) => setPlan({ ...plan, description: e.target.value })} />
            <p className="text-sm text-slate-500 dark:text-slate-400">
              Week {week} of {plan.weekCount}. Today is {getTodayWeekday()}.
            </p>
          </section>

          <div className="flex flex-wrap gap-2" role="group" aria-label="Plan weeks">
            {Array.from({ length: plan.weekCount }, (_, index) => (
              <button
                key={index}
                type="button"
                aria-pressed={week === index + 1}
                className={`min-h-11 rounded-xl px-3 text-sm font-semibold ${week === index + 1 ? 'bg-slate-900 text-white dark:bg-slate-200 dark:text-slate-900' : ''}`}
                onClick={() => setWeek(index + 1)}
              >
                Week {index + 1}
              </button>
            ))}
            {plan.weekCount < MAX_WEEKS && (
              <button type="button" className="min-h-11 rounded-xl border border-slate-300 px-3 text-sm dark:border-slate-600" onClick={() => {
                setPlan({ ...plan, weekCount: plan.weekCount + 1 });
                setWeek(plan.weekCount + 1);
              }}>
                Add week
              </button>
            )}
          </div>
          </fieldset>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-[16rem_minmax(0,1fr)]">
            <fieldset className="min-w-0 space-y-2" disabled={frozen}>
              {WEEKDAYS.map((weekday, index) => {
                const item = dayAt(week, index);
                return (
                  <button
                    key={weekday}
                    type="button"
                    aria-pressed={dayIndex === index}
                    onClick={() => setDayIndex(index)}
                    className={`card w-full py-3 text-left text-sm font-semibold ${dayIndex === index ? 'border-slate-900 dark:border-slate-200' : ''}`}
                  >
                    {weekday.slice(0, 3)} · {item.restDay ? 'Rest' : item.name || 'Training'} · {item.exercises.length > 0 ? estimateSessionMinutes(item) : 0} min
                  </button>
                );
              })}
            </fieldset>
            <section className="card min-w-0" aria-label="Day builder">
                  <fieldset className="mb-3 flex min-w-0 flex-wrap items-center gap-2" disabled={frozen}>
                    <input className="field min-w-0" value={day.name} onChange={(e) => updateDay({ ...day, name: e.target.value })} aria-label="Day name" />
                    <label className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-xl px-2 text-sm font-semibold">
                      <input
                        type="checkbox"
                        checked={day.restDay}
                        onChange={(e) => updateDay({ ...day, restDay: e.target.checked })}
                        className="h-6 w-6 shrink-0 cursor-pointer rounded accent-emerald-600"
                      />
                      Rest day
                    </label>
                    {copyTarget && (
                      <button type="button" className={SECONDARY} disabled={locked} onClick={(e) => copyToNextDay(e.currentTarget)}>
                        Copy to {WEEKDAYS[copyTarget.dayIndex]}{copyTarget.week === week ? '' : `, week ${copyTarget.week}`}
                      </button>
                    )}
                  </fieldset>
                  {/* Outside the fieldsets, which would disable its buttons too. */}
                  {questionAt('day')}
                  <fieldset className="min-w-0" disabled={frozen}>
                  {day.restDay && day.exercises.length > 0 && (
                    <p className="mb-3 text-sm text-slate-500 dark:text-slate-400">
                      {countExercises(day)} {day.exercises.length === 1 ? 'is' : 'are'} removed when you save. Untick Rest day to keep {day.exercises.length === 1 ? 'it' : 'them'}.
                    </p>
                  )}
                  {!day.restDay && day.exercises.map((exercise, exerciseIndex) => (
                    <div key={`${exercise.exerciseId}-${exerciseIndex}`} className="mb-3 rounded-xl border border-slate-200 p-3 dark:border-slate-700">
                      <p className="font-semibold">{exercise.name}</p>
                      <div className="mt-2 grid gap-2 sm:grid-cols-3">
                        <label className="text-xs font-semibold">
                          Rest seconds
                          <input className="field" type="number" min={0} max={600} value={exercise.restSeconds} onChange={(e) => {
                            const next = [...day.exercises];
                            next[exerciseIndex] = { ...exercise, restSeconds: Number(e.target.value) };
                            updateDay({ ...day, exercises: next });
                          }} />
                        </label>
                        <label className="text-xs font-semibold">
                          Superset
                          <input className="field" type="number" min={1} max={20} value={exercise.supersetGroup ?? ''} onChange={(e) => {
                            const next = [...day.exercises];
                            next[exerciseIndex] = { ...exercise, supersetGroup: e.target.value ? Number(e.target.value) : null };
                            updateDay({ ...day, exercises: next });
                          }} />
                        </label>
                        <label className="text-xs font-semibold">
                          Log type
                          <select className="field" value={exercise.logType} onChange={(e) => {
                            const next = [...day.exercises];
                            next[exerciseIndex] = { ...exercise, logType: e.target.value as PlanExerciseDraft['logType'] };
                            updateDay({ ...day, exercises: next });
                          }}>
                            <option value="weight_reps">Weight and reps</option>
                            <option value="reps">Reps</option>
                            <option value="duration">Duration</option>
                            <option value="reps_duration">Reps and duration</option>
                          </select>
                        </label>
                      </div>
                      <label className="mt-2 block text-xs font-semibold">
                        Note
                        <input className="field" value={exercise.notes} maxLength={500} onChange={(e) => {
                          const next = [...day.exercises];
                          next[exerciseIndex] = { ...exercise, notes: e.target.value };
                          updateDay({ ...day, exercises: next });
                        }} />
                      </label>
                    </div>
                  ))}
                  <label className="label" htmlFor="plan-library-search">Exercise library</label>
                  <input id="plan-library-search" className="field mb-2" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search your catalog" />
                  <div className="max-h-64 space-y-1 overflow-y-auto">
                    {library.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className="flex min-h-11 w-full items-center justify-between rounded-xl px-2 text-left text-sm"
                        onClick={() => updateDay({
                          ...day,
                          restDay: false,
                          exercises: [...(day.restDay ? [] : day.exercises), {
                            exerciseId: item.id,
                            name: item.name,
                            muscleGroup: item.muscleGroup,
                            equipment: item.equipment,
                            logType: 'weight_reps',
                            restSeconds: 90,
                            supersetGroup: null,
                            notes: '',
                            sets: [workingSet(1), workingSet(2), workingSet(3)],
                          }],
                        })}
                      >
                        <span>{item.name}</span>
                        <span className="text-slate-500">{item.equipment}</span>
                      </button>
                    ))}
                  </div>
                  </fieldset>
            </section>
          </div>

          <section className="card" aria-label="Custom exercise">
            <h2 className="section-title">Custom exercise</h2>
            <div className="flex flex-wrap gap-2">
              <input className="field" aria-label="Custom exercise name" value={customName} onChange={(e) => setCustomName(e.target.value)} placeholder="Name" />
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  if (!user || !customName.trim()) return;
                  void saveCustomExercise(user.id, {
                    name: customName.trim(),
                    muscleGroup: 'Other',
                    equipment: 'Other',
                    logType: 'weight_reps',
                    cue: '',
                  }).then(() => {
                    setCustomName('');
                    return listCustomExercises(user.id).then(setCustom);
                  }).catch((e: unknown) => fail(e, 'save'));
                }}
              >
                Add to my catalog
              </button>
            </div>
          </section>

          {shownPreview && (
            <section className="card" aria-label="Next week preview">
              <h2 className="section-title">Next week, if you confirm</h2>
              {shownPreview.changes.length === 0 && (
                <p className="text-sm">No changes suggested from your last 7 days of finished workouts.</p>
              )}
              {shownPreview.changes.map((change) => (
                <p key={`${change.dayIndex}-${change.exerciseId}-${change.occurrence}`} className="mb-2 text-sm">
                  <span className="font-semibold">{change.name}</span> ({change.dayName}): {change.from} → {change.to}. {change.reason}
                </p>
              ))}
              {shownPreview.missing.length > 0 && (
                <p className="mb-2 text-sm">Not in week {week + 1}, so left out: {shownPreview.missing.join(', ')}.</p>
              )}
              {shownPreview.changes.length > 0 && (week < MAX_WEEKS ? (
                <button type="button" className="btn-primary" disabled={locked} onClick={() => applyPreview(shownPreview)}>
                  {shownPreview.copiesWeek
                    ? `Copy this week to week ${week + 1} with these changes`
                    : `Apply to week ${week + 1}`}
                </button>
              ) : (
                <p className="text-sm">Week {MAX_WEEKS} is the last week a plan can have.</p>
              ))}
            </section>
          )}

          {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
          {justSaved && !dirty && <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">Plan saved.</p>}
          {questionAt('actions')}
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-primary" disabled={locked} onClick={(e) => void handleSave(e.currentTarget)}>
              {busy === 'saving' ? 'Saving…' : 'Save plan'}
            </button>
            <button type="button" className={SECONDARY} disabled={locked || !plan.id || plan.active} onClick={() => void handleActivate()}>
              Make active
            </button>
            <button type="button" className={SECONDARY} disabled={locked} onClick={() => void handlePreview()}>
              Preview next week
            </button>
            <button
              type="button"
              className={SECONDARY}
              ref={startButtonRef}
              disabled={locked || !canStart}
              onClick={(e) => leavePlan(e.currentTarget, 'actions', 'Start without saving', () => void handleStart())}
            >
              Start this day
            </button>
          </div>
          {startError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{startError}</p>}
          {inProgress && (
            <ReplaceWorkoutConfirm
              current={inProgress.current}
              busy={busy === 'starting'}
              onConfirm={() => void handleStart(inProgress)}
              onCancel={closeInProgress}
            />
          )}
        </div>
      )}
    </div>
  );
}
