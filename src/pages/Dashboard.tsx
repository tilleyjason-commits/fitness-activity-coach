import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { addDays, format, startOfWeek, subDays } from 'date-fns';
import { ChevronRight, CheckCircle2, Dumbbell, Play } from 'lucide-react';
import { useAuth } from '~/context/AuthContext';
import { useProfile } from '~/context/ProfileContext';
import { useDailyLog } from '~/hooks/useDailyLog';
import { useSupplements } from '~/hooks/useSupplements';
import {
  dismissRecommendation,
  getExerciseLogs,
  getLogsBetween,
  getRecentWeighIns,
  reconcileInapplicableRecommendations,
  syncRecommendations,
} from '~/lib/db';
import {
  getActiveWorkout,
  getCompletedWorkoutsBetween,
  getWeeklyRoutines,
  hasCompletedWorkout,
} from '~/lib/workout-repo';
import { compareLifts, type LiftComparison } from '~/lib/training-surface';
import { getTodayWeekday, getWorkoutTotals, routineHasItems } from '~/lib/workout-mappers';
import {
  computeWeeklyDerived,
  EMPTY_WEEKLY,
  evaluateDay,
  firstScoredDay,
  getRuleById,
  isWeeklyDependentRule,
  trainingDaysOf,
  type WeeklyDerived,
} from '~/lib/evaluate';
import {
  activeSlugSet,
  inapplicableSupplementRuleIds,
  isCanonicalActive,
  isSupplementRuleApplicable,
} from '~/lib/supplements';
import { calorieMinimumNote, resolveTargets, type MacroTargets } from '~/lib/constants';
import {
  SEVERITY_ORDER,
  type DailyLog,
  type DailyRoutine,
  type Recommendation,
  type WorkoutState,
} from '~/lib/types';
import { StatusDot, type DotStatus } from '~/components/StatusDot';
import { Skeleton, SkeletonCard } from '~/components/Skeleton';
import { RecommendationCard } from '~/components/RecommendationCard';

const WeightSparkline = lazy(() => import('~/components/WeightSparkline'));

interface ComplianceItem {
  label: string;
  status: DotStatus;
  /** Each glanceable status is also the shortcut to its logging surface. */
  to: string;
}

function recommendationAction(ruleId: string, domain: string | undefined): { to: string; label: string } {
  if (
    ruleId.includes('protein') ||
    ruleId.includes('calories') ||
    ruleId.includes('meal') ||
    ruleId.includes('snack') ||
    ruleId.includes('dinner')
  ) {
    return { to: '/macros', label: 'Log food' };
  }
  if (ruleId.includes('casein')) return { to: '/log/nutrition', label: 'Log PM protein' };
  if (
    ruleId.includes('caffeine') ||
    ruleId.includes('bedtime') ||
    ruleId.includes('wake') ||
    ruleId.includes('screen') ||
    ruleId.includes('sleep')
  ) {
    return { to: '/log/sleep', label: 'Log sleep' };
  }
  if (
    ruleId.includes('creatine') ||
    ruleId.includes('vitamin') ||
    ruleId.includes('magnesium') ||
    ruleId.includes('beta_alanine') ||
    ruleId.includes('omega3')
  ) {
    return { to: '/log/supplements', label: 'Log supplements' };
  }
  if (domain === 'training') return { to: '/training', label: 'Open workout' };
  if (domain === 'recovery') return { to: '/log/subjective', label: 'Log recovery' };
  return { to: '/log', label: 'Open log' };
}

/**
 * Check = done/passed, × = logged but failing, ring = not logged yet.
 * Labels are protocol-neutral (PM Protein, not a specific product). Creatine
 * appears only while the user has an active canonical creatine supplement
 * (or as a legacy fallback when the list cannot load).
 */
function complianceItems(
  log: DailyLog | null,
  includeCreatine: boolean,
  proteinMinG: number,
  coachingFlags: readonly string[] = [],
): ComplianceItem[] {
  const flags = new Set(coachingFlags);
  const items: ComplianceItem[] = [
    { label: 'Train', to: '/training', status: log?.training_done ? 'pass' : 'pending' },
    {
      label: 'Protein',
      to: '/macros',
      status:
        log == null || log.daily_protein_g === null
          ? 'pending'
          : log.daily_protein_g >= proteinMinG
            ? 'pass'
            : 'fail',
    },
  ];
  if (flags.has('habit_casein')) {
    items.push({ label: 'PM Protein', to: '/log/nutrition', status: log?.casein_taken ? 'pass' : 'pending' });
  }
  if (flags.has('habit_snack_3pm')) {
    items.push({ label: 'Snack', to: '/macros', status: log?.snack_3pm_logged ? 'pass' : 'pending' });
  }
  items.push({
    label: 'Sleep',
    to: '/log/sleep',
    status:
      log == null || log.sleep_quality === null
        ? 'pending'
        : log.sleep_quality >= 3
          ? 'pass'
          : 'fail',
  });
  if (includeCreatine) {
    items.push({
      label: 'Creatine',
      to: '/log/supplements',
      status: log?.creatine_taken ? 'pass' : 'pending',
    });
  }
  return items;
}

function greeting(firstName: string | null): string {
  const hour = new Date().getHours();
  const base = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  return firstName ? `${base}, ${firstName}` : base;
}

/** First name from auth metadata; never guessed from the email address. */
function resolveFirstName(user: { user_metadata?: Record<string, unknown> } | null): string | null {
  const meta = user?.user_metadata;
  const raw = meta?.first_name ?? meta?.full_name ?? meta?.name;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  return raw.trim().split(/\s+/)[0];
}

type TodayWorkout =
  | { kind: 'loading' }
  | { kind: 'active'; workout: WorkoutState; routineName: string | null }
  | { kind: 'completed' }
  | { kind: 'routine'; routine: DailyRoutine }
  | { kind: 'none' }
  | { kind: 'error' };

/** One coach sentence from real training state — no invented metrics. */
function coachLine(today: TodayWorkout): string | null {
  if (today.kind === 'active') {
    const totals = getWorkoutTotals(today.workout);
    return `Workout in progress — ${totals.completedSets}/${totals.totalSets} sets done.`;
  }
  if (today.kind === 'completed') return 'Training is done — recovery is the job now.';
  if (today.kind === 'routine') {
    const name = today.routine.name.trim() || `${today.routine.day}'s routine`;
    return `${name} is on the plan today.`;
  }
  return null;
}

/**
 * One glance answers "what's today's session?" — routine preset, in-flight
 * progress, or done. A failed load says so and offers a retry; it never
 * pretends there is no routine.
 */
function TodayWorkoutCard({ today, onRetry }: { today: TodayWorkout; onRetry: () => void }) {
  if (today.kind === 'loading') {
    return (
      <section className="card min-w-0" aria-label="Today's workout">
        <h2 className="section-title">Today&apos;s workout</h2>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="flex min-w-0 flex-1 items-center gap-2.5">
            <Skeleton className="h-6 w-6 shrink-0 rounded-full" />
            <span className="block w-full space-y-1.5">
              <Skeleton className="h-3.5 w-1/2" />
              <Skeleton className="h-3 w-1/3" />
            </span>
          </span>
          <Skeleton className="h-11 w-24 shrink-0 rounded-xl" />
        </div>
      </section>
    );
  }

  if (today.kind === 'error') {
    return (
      <section className="card min-w-0" aria-label="Today's workout">
        <h2 className="section-title">Today&apos;s workout</h2>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p role="alert" className="min-w-0 flex-1 text-sm text-red-600 dark:text-red-400">
            Couldn&apos;t load today&apos;s workout. Your saved data is safe.
          </p>
          <button
            type="button"
            onClick={onRetry}
            className="flex min-h-11 shrink-0 items-center rounded-xl border border-slate-300 px-4 text-sm font-semibold text-slate-700 dark:border-slate-600 dark:text-slate-200"
          >
            Retry
          </button>
        </div>
      </section>
    );
  }

  let body: { title: string; detail: string | null; cta: string };
  if (today.kind === 'active') {
    const totals = getWorkoutTotals(today.workout);
    body = {
      title: today.routineName ?? 'Workout in progress',
      detail: `${totals.completedSets}/${totals.totalSets} sets done${
        totals.totalCardioMinutes > 0 ? ` · ${totals.totalCardioMinutes} min cardio` : ''
      }`,
      cta: 'Resume',
    };
  } else if (today.kind === 'completed') {
    body = { title: 'Workout completed', detail: 'Nice work — see it in History.', cta: 'Open Workout' };
  } else if (today.kind === 'routine') {
    const count = today.routine.exercises.length + today.routine.cardioExercises.length;
    body = {
      title: today.routine.name.trim() || `${today.routine.day} routine`,
      detail: `${count} exercise${count === 1 ? '' : 's'} queued`,
      cta: 'Start',
    };
  } else {
    body = { title: 'No routine for today', detail: 'Start blank or plan the week.', cta: 'Open Workout' };
  }

  return (
    <section className="card min-w-0" aria-label="Today's workout">
      <h2 className="section-title">Today&apos;s workout</h2>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 basis-36 items-center gap-2.5">
          {today.kind === 'completed' ? (
            <CheckCircle2 className="h-6 w-6 shrink-0 text-emerald-500" aria-hidden />
          ) : (
            <Dumbbell className="h-6 w-6 shrink-0 text-emerald-500" aria-hidden />
          )}
          <div className="min-w-0 flex-1">
            <p className="break-words text-sm font-semibold">{body.title}</p>
            {body.detail && (
              <p className="break-words text-xs text-slate-500 dark:text-slate-400">{body.detail}</p>
            )}
          </div>
        </div>
        <Link
          to="/training"
          className="flex min-h-11 shrink-0 items-center gap-1.5 rounded-xl bg-emerald-700 px-3.5 text-sm font-semibold text-white transition-colors hover:bg-emerald-800"
        >
          <Play className="h-4 w-4 shrink-0" aria-hidden />
          {body.cta}
        </Link>
      </div>
    </section>
  );
}

interface MacroReadingProps {
  label: string;
  /** Optional explicit caption when a target has an acceptable buffer range. */
  caption?: string;
  /** Remaining amount; negative means the target is already exceeded. */
  left: number;
  consumed: number;
  target: number;
  unit?: string;
  /** Bar + figure tint: emerald on track, amber short, red over. */
  tone: 'ok' | 'short' | 'over';
  align?: 'left' | 'right';
}

const TONE_TEXT: Record<MacroReadingProps['tone'], string> = {
  ok: '',
  short: 'text-amber-600 dark:text-amber-400',
  over: 'text-red-600 dark:text-red-400',
};

const TONE_BAR: Record<MacroReadingProps['tone'], string> = {
  ok: 'bg-emerald-500',
  short: 'bg-amber-500',
  over: 'bg-red-500',
};

function MacroReading({
  label,
  caption,
  left,
  consumed,
  target,
  unit = '',
  tone,
  align = 'left',
}: MacroReadingProps) {
  const over = left < 0;
  return (
    <div className={`min-w-0 ${align === 'right' ? 'text-right' : ''}`}>
      <p className="text-xs text-slate-500 dark:text-slate-400">
        {caption ?? (over ? `${label} over` : `${label} left`)}
      </p>
      <p className={`text-stat font-bold tabular-nums ${TONE_TEXT[tone]}`}>
        {Math.abs(Math.round(left)).toLocaleString()}
        {unit && <span className="text-base font-semibold">{unit}</span>}
      </p>
      <p className="text-xs text-slate-500 dark:text-slate-400">
        {Math.round(consumed).toLocaleString()} of {Math.round(target).toLocaleString()}
      </p>
    </div>
  );
}

function MacroBar({ pct, tone, label }: { pct: number; tone: MacroReadingProps['tone']; label: string }) {
  return (
    <div
      className="h-1.5 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700"
      role="progressbar"
      aria-valuenow={Math.round(pct)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={label}
    >
      <div className={`h-full transition-all ${TONE_BAR[tone]}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

/**
 * The two figures Home exists to answer: how much food is left today. Reads
 * from the same daily_logs totals the macro tracker writes, so it never
 * disagrees with the meal pages.
 */
function MacroHero({
  log,
  targets,
  note,
}: {
  log: DailyLog | null;
  targets: MacroTargets;
  note: string | null;
}) {
  const calories = log?.daily_calories ?? 0;
  const protein = log?.daily_protein_g ?? 0;

  const caloriesLeft = targets.calories - calories;
  const proteinLeft = targets.proteinG - protein;

  const caloriesTone = calories > targets.caloriesMax ? 'over' : 'ok';
  const proteinTone = proteinLeft <= 0 ? 'ok' : protein > 0 ? 'short' : 'ok';

  const pct = (value: number, target: number) =>
    target <= 0 ? 0 : Math.min(100, Math.max(0, (value / target) * 100));

  return (
    <div className="flex min-w-0 flex-col">
      <Link
        to="/macros"
        className="card block min-w-0 grow transition-colors hover:border-emerald-500/50"
      >
        <span className="sr-only">Today&apos;s macros — open the meal tracker. </span>
        <div className="mb-3 flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <MacroReading
            label="Calories"
            caption={
              calories > targets.caloriesMax
                ? 'Calories over range'
                : calories > targets.calories
                  ? 'Calories above target · in range'
                  : 'Calories left'
            }
            left={caloriesLeft}
            consumed={calories}
            target={targets.calories}
            tone={caloriesTone}
          />
          <MacroReading
            label="Protein"
            left={proteinLeft}
            consumed={protein}
            target={targets.proteinG}
            unit="g"
            tone={proteinTone}
            align="right"
          />
        </div>
        <div className="space-y-1.5">
          <MacroBar pct={pct(calories, targets.calories)} tone={caloriesTone} label="Calories logged" />
          <MacroBar pct={pct(protein, targets.proteinG)} tone={proteinTone} label="Protein logged" />
        </div>
      </Link>
      {note && <p className="mt-2 px-1 text-xs text-slate-500 dark:text-slate-400">{note}</p>}
    </div>
  );
}

export default function Dashboard() {
  const { user } = useAuth();
  const today = format(new Date(), 'yyyy-MM-dd');
  const { log, loading } = useDailyLog(today);
  const { profile, loaded: profileLoaded } = useProfile();
  const [recs, setRecs] = useState<Recommendation[]>([]);
  const [weighIns, setWeighIns] = useState<DailyLog[]>([]);
  const [weeklyRaw, setWeeklyRaw] = useState<{
    logs: DailyLog[];
    exercises: Awaited<ReturnType<typeof getExerciseLogs>>;
    prevLogs: DailyLog[];
    lifts: LiftComparison;
    weekStart: string;
    trainingDays: ReadonlySet<string>;
  } | null>(null);
  // Weekly-dependent rules must not be scored until the week's data settles:
  // EMPTY_WEEKLY is a placeholder, not "nothing happened this week".
  const [weeklyStatus, setWeeklyStatus] = useState<'loading' | 'loaded' | 'failed'>('loading');
  // One recommendation sync in flight at a time; a newer run supersedes any
  // queued one, and a superseded run's result is dropped.
  const syncChainRef = useRef<Promise<void>>(Promise.resolve());
  const syncGenRef = useRef(0);
  const [todayWorkout, setTodayWorkout] = useState<TodayWorkout>({ kind: 'loading' });
  const [workoutAttempt, setWorkoutAttempt] = useState(0);
  const [recsError, setRecsError] = useState(false);
  /** Hidden while the dismissal is being saved; the card keeps its place in recs. */
  const [dismissingIds, setDismissingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [failedDismissId, setFailedDismissId] = useState<string | null>(null);
  const [recsAttempt, setRecsAttempt] = useState(0);
  const {
    supplements,
    loading: supplementsLoading,
    error: supplementsError,
  } = useSupplements();

  // Legacy fallback: if the list cannot load (e.g. migration 013 not applied
  // yet), keep the pre-013 behavior of always showing Creatine. While loading,
  // omit only the Creatine dot so the rest of the row renders without flicker.
  const targets = resolveTargets(profile);
  const showCreatine = supplementsError
    ? true
    : !supplementsLoading && isCanonicalActive(supplements, 'creatine');

  useEffect(() => {
    if (!user) return;
    getRecentWeighIns(user.id, 8)
      .then(setWeighIns)
      .catch(() => setWeighIns([]));
  }, [user]);

  // Today's Workout card state, from the same repository the Workout tab uses.
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    const userId = user.id;

    async function loadTodayWorkout() {
      try {
        const [active, routines, completed] = await Promise.all([
          getActiveWorkout(userId, today),
          getWeeklyRoutines(userId),
          hasCompletedWorkout(userId, today),
        ]);
        if (cancelled) return;
        const routine = routines[getTodayWeekday()];
        const routinePreset = routine && routineHasItems(routine) ? routine : null;
        if (active) {
          setTodayWorkout({
            kind: 'active',
            workout: active,
            routineName: routinePreset?.name.trim() || null,
          });
        } else if (completed) {
          setTodayWorkout({ kind: 'completed' });
        } else if (routinePreset) {
          setTodayWorkout({ kind: 'routine', routine: routinePreset });
        } else {
          setTodayWorkout({ kind: 'none' });
        }
      } catch {
        // Say so. "No routine for today" would be a false statement here.
        if (!cancelled) setTodayWorkout({ kind: 'error' });
      }
    }

    void loadTodayWorkout();
    return () => {
      cancelled = true;
    };
  }, [user, today, workoutAttempt]);

  // Weekly-derived context (volume, weight/waist trend, weakest area) for the
  // rule engine — same current-week/prior-week window WeeklySummary uses.
  // Without this, Home evaluates every rule with EMPTY_WEEKLY and the Sunday
  // weekly rules never fire on the surface most people actually look at.
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    const userId = user.id;
    setWeeklyStatus('loading');

    async function loadWeekly() {
      try {
        const weekStartDate = startOfWeek(new Date(), { weekStartsOn: 1 });
        const weekStart = format(weekStartDate, 'yyyy-MM-dd');
        const weekEnd = format(addDays(weekStartDate, 6), 'yyyy-MM-dd');
        const prevStart = format(subDays(weekStartDate, 7), 'yyyy-MM-dd');
        const prevEnd = format(subDays(weekStartDate, 1), 'yyyy-MM-dd');

        const [logs, prevLogs, routines, workouts] = await Promise.all([
          getLogsBetween(userId, weekStart, weekEnd),
          getLogsBetween(userId, prevStart, prevEnd),
          getWeeklyRoutines(userId),
          getCompletedWorkoutsBetween(userId, prevStart, weekEnd),
        ]);
        const exercises = await getExerciseLogs(logs.map((l) => l.id));
        if (cancelled) return;
        setWeeklyRaw({
          logs,
          exercises,
          prevLogs,
          lifts: compareLifts(workouts, weekStart),
          weekStart,
          trainingDays: trainingDaysOf(routines),
        });
        setWeeklyStatus('loaded');
      } catch {
        // Degrade to EMPTY_WEEKLY for display, but weekly-dependent rules are
        // left out of the sync so a stored weekly recommendation stays as-is.
        if (!cancelled) {
          setWeeklyRaw(null);
          setWeeklyStatus('failed');
        }
      }
    }

    void loadWeekly();
    return () => {
      cancelled = true;
    };
  }, [user, today]);

  const weekly = useMemo<WeeklyDerived>(
    () =>
      weeklyRaw
        ? computeWeeklyDerived(
            weeklyRaw.logs,
            weeklyRaw.exercises,
            weeklyRaw.prevLogs,
            weeklyRaw.lifts,
            profile,
            {
              firstDay: firstScoredDay(weeklyRaw.weekStart, weeklyRaw.logs, weeklyRaw.prevLogs),
              today,
              trainingDays: weeklyRaw.trainingDays,
              activeSupplementSlugs: supplementsError ? null : activeSlugSet(supplements),
            },
          )
        : EMPTY_WEEKLY,
    [weeklyRaw, profile, today, supplements, supplementsError],
  );

  // Re-evaluate the rules and reconcile the recommendations table whenever
  // today's log changes (profile supplies training_time for timing rules).
  // Waits for the supplement list so built-in supplement rules sync only when
  // their canonical slug is active; rules for deactivated supplements are
  // reconciled away instead. If the list fails to load, fall back to syncing
  // everything (pre-013 behavior).
  useEffect(() => {
    if (!user || loading || !profileLoaded || supplementsLoading) return;
    if (weeklyStatus === 'loading') return;
    if (!log) {
      // Functional update so an already-empty list does not trigger a re-render.
      setRecs((current) => (current.length === 0 ? current : []));
      return;
    }

    let cancelled = false;
    const userId = user.id;
    const evaluated = evaluateDay(log, weekly, profile);
    const results =
      weeklyStatus === 'failed'
        ? evaluated.filter((result) => !isWeeklyDependentRule(result.rule))
        : evaluated;
    // A stored warning can outlive its rule's trigger (a low total from earlier
    // today, say). It stays in the table but is not shown.
    const notDue = new Set(
      results.filter((result) => result.skipReason === 'trigger').map((result) => result.rule.id),
    );
    const gen = ++syncGenRef.current;

    async function refreshRecommendations() {
      // A newer run was scheduled while this one waited: skip it entirely.
      if (cancelled || gen !== syncGenRef.current) return;
      try {
        let next: Recommendation[];
        if (supplementsError) {
          next = await syncRecommendations(userId, today, results);
        } else {
          const activeSlugs = activeSlugSet(supplements);
          const applicable = results.filter((result) =>
            isSupplementRuleApplicable(result.rule.id, activeSlugs),
          );
          // Derive this from the complete canonical map rather than today's
          // evaluated results. A disabled rule may not evaluate today (for
          // example, magnesium without a logged bedtime), but any stale
          // recommendation must still hide.
          const inapplicableIds = inapplicableSupplementRuleIds(activeSlugs);
          await reconcileInapplicableRecommendations(userId, today, inapplicableIds);
          next = await syncRecommendations(userId, today, applicable);
        }
        if (!cancelled && gen === syncGenRef.current) {
          setRecs(next.filter((rec) => !notDue.has(rec.rule_id)));
          setRecsError(false);
        }
      } catch (error) {
        if (!cancelled && gen === syncGenRef.current) {
          console.error('Failed to refresh recommendations:', error);
          setRecsError(true);
        }
      }
    }

    syncChainRef.current = syncChainRef.current.then(refreshRecommendations, refreshRecommendations);
    return () => {
      cancelled = true;
    };
  }, [
    user,
    log,
    loading,
    profile,
    profileLoaded,
    today,
    supplements,
    supplementsLoading,
    supplementsError,
    weekly,
    weeklyStatus,
    recsAttempt,
  ]);

  const sortedRecs = useMemo(
    () =>
      recs
        .filter((rec) => !dismissingIds.has(rec.id))
        .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]),
    [recs, dismissingIds],
  );

  const sparkData = useMemo(
    () =>
      weighIns
        .filter((l) => l.weekly_weight_lb !== null)
        .map((l) => ({
          date: format(new Date(`${l.log_date}T00:00:00`), 'M/d'),
          weight: l.weekly_weight_lb as number,
        })),
    [weighIns],
  );

  async function handleDismiss(id: string) {
    setFailedDismissId(null);
    setDismissingIds((current) => new Set(current).add(id));
    try {
      await dismissRecommendation(id);
      setRecs((current) => current.filter((r) => r.id !== id));
    } catch (e) {
      console.error(e);
      setFailedDismissId(id);
    }
    // Saved: it is gone from recs. Not saved: it shows again, unless a refresh resolved it.
    setDismissingIds((current) => new Set([...current].filter((other) => other !== id)));
  }

  return (
    <div>
      <header className="mb-5">
        <p className="text-sm text-slate-500 dark:text-slate-400">
          {format(new Date(), 'EEEE, MMMM d')}
        </p>
        <h1 className="text-display font-bold">{greeting(resolveFirstName(user))}</h1>
        {coachLine(todayWorkout) && (
          <p className="mt-0.5 text-sm text-slate-600 dark:text-slate-300">
            {coachLine(todayWorkout)}
          </p>
        )}
      </header>

      <div className="mb-4 grid grid-cols-1 gap-4 md:grid-cols-2">
        <MacroHero log={log} targets={targets} note={calorieMinimumNote(profile)} />

        <TodayWorkoutCard
          today={todayWorkout}
          onRetry={() => {
            setTodayWorkout({ kind: 'loading' });
            setWorkoutAttempt((n) => n + 1);
          }}
        />
      </div>

      {/* Secondary glance: status only, each dot still its own shortcut. */}
      <section className="card mb-4 py-2" aria-label="Today's compliance">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {complianceItems(log, showCreatine, targets.proteinMinG, profile?.coaching_flags).map((item) => (
            <Link
              key={item.label}
              to={item.to}
              className="inline-flex min-h-11 items-center rounded-lg px-1.5 py-2 transition-colors hover:bg-slate-100 dark:hover:bg-slate-700/60"
            >
              <StatusDot status={item.status} label={item.label} layout="inline" />
            </Link>
          ))}
        </div>
      </section>

      <section className="mb-4" aria-label="Recommendations">
        <h2 className="section-title">Needs attention</h2>
        {sortedRecs[0] && sortedRecs[0].id === failedDismissId && (
          <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">
            Could not dismiss that recommendation. Check your connection and try again.
          </p>
        )}
        {loading || supplementsLoading ? (
          <SkeletonCard label="Evaluating today's rules" lines={['w-1/4', 'w-full', 'w-3/5']} />
        ) : sortedRecs.length === 0 && recsError ? (
          <div className="card flex flex-wrap items-center justify-between gap-3">
            <p role="alert" className="min-w-0 flex-1 text-sm text-red-600 dark:text-red-400">
              Couldn&apos;t refresh your coaching items, so this is not an all-clear.
            </p>
            <button
              type="button"
              onClick={() => setRecsAttempt((n) => n + 1)}
              className="flex min-h-11 shrink-0 items-center rounded-xl border border-slate-300 px-4 text-sm font-semibold text-slate-700 dark:border-slate-600 dark:text-slate-200"
            >
              Retry
            </button>
          </div>
        ) : sortedRecs.length === 0 ? (
          <div className="card flex items-center gap-3">
            <CheckCircle2 className="h-6 w-6 shrink-0 text-emerald-500" aria-hidden />
            <p className="text-sm text-slate-600 dark:text-slate-300">
              {log
                ? 'All clear — nothing needs attention right now.'
                : 'Nothing logged today yet. Start with training, nutrition, or sleep.'}
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {/* Home shows the single highest-severity item; the rest live on Progress. */}
            {(() => {
              const rule = getRuleById(sortedRecs[0].rule_id);
              const action = recommendationAction(sortedRecs[0].rule_id, rule?.domain);
              return (
                <RecommendationCard
                  severity={sortedRecs[0].severity}
                  message={sortedRecs[0].message}
                  domain={rule?.domain}
                  actionTo={action.to}
                  actionLabel={action.label}
                  evidence={rule?.evidence}
                  onDismiss={() => void handleDismiss(sortedRecs[0].id)}
                />
              );
            })()}
            {sortedRecs.length > 1 && (
              <Link
                to="/weekly"
                className="flex min-h-11 items-center justify-between rounded-xl px-1 text-sm font-medium text-slate-500 transition-colors hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200"
              >
                {sortedRecs.length - 1} more in Progress
                <ChevronRight className="h-4 w-4" aria-hidden />
              </Link>
            )}
          </div>
        )}
      </section>

      {sparkData.length >= 2 && (
        <Suspense
          fallback={(
            <section className="card" aria-label="Weight trend">
              <h2 className="section-title">Weight trend</h2>
              <Skeleton className="h-20 w-full rounded-lg" />
            </section>
          )}
        >
          <WeightSparkline data={sparkData} />
        </Suspense>
      )}
    </div>
  );
}
